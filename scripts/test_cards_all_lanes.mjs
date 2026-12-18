#!/usr/bin/env node
// The homepage shortest/longest cards (edge baker, cloudflare/shared/bake.js) compare every passenger-vehicle
// lane: general, Ready and SENTRI. Same cases as CardsAcrossAllLanesTest in test_bake_static_waits.py.
// Run: node scripts/test_cards_all_lanes.mjs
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
assert.deepEqual([f.short, f["short-hint"], f.long, f["long-hint"]], ["5 min", "Veterans · SENTRI lanes", "90 min", "B&amp;M · Ready lanes"]);

// The shortest lane wins even when a general lane is open.
const open = closed.replace("General Lanes: Lanes Closed Ready Lanes: At 9:00 am CST 45 min delay 2 lane(s) open", "General Lanes: At 9:00 am CST 120 min delay 1 lane(s) open");
f = buildFields(open, NOW);
assert.deepEqual([f.short, f["short-hint"], f.long, f["long-hint"]], ["5 min", "Veterans · SENTRI lanes", "120 min", "Los Indios · general lanes"]);

// Ties: shortest goes to the earlier bridge, longest to the later one.
const tie = feed(
  item("Brownsville - B&amp;M", "General Lanes: At 9:00 am CST 50 min delay 2 lane(s) open Ready Lanes: At 9:00 am CST 10 min delay 1 lane(s) open"),
  item("Brownsville - Gateway", "General Lanes: At 9:00 am CST 10 min delay 2 lane(s) open Ready Lanes: At 9:00 am CST 50 min delay 1 lane(s) open"),
);
f = buildFields(tie, NOW);
assert.equal(f["short-hint"], "B&amp;M · Ready lanes");
assert.equal(f["long-hint"], "Gateway · Ready lanes");

// Nothing reporting a wait: dash and the original hints.
f = buildFields(closed.replace(/\d+ min delay/g, "N/A"), NOW);
assert.equal(f.short, "—");
assert.equal(f["short-hint"], "Across open general lanes");
console.log("cards across all lanes: ok");
