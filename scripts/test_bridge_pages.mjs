#!/usr/bin/env node
// Tests the live wait-time block for the bridge pages. The real pages no longer carry its marker (Dec 20 2026), so
// they must be served untouched; the block itself is tested on copies with the marker put back:
// cloudflare/shared/bake.js (buildBridgeBlock) and functions/_middleware.js (serveBridge).
// Fake KV and static pages; the clock is stubbed. Run: node scripts/test_bridge_pages.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { onRequest } from "../functions/_middleware.js";
import { buildBridgeBlock, buildFields, applyBridgeBlock, BRIDGE_PAGE_IDS, BRIDGE_MAX_AGE_MS } from "../cloudflare/shared/bake.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const XML = fs.readFileSync(path.join(ROOT, "data", "bwt.xml"), "utf8");
// data/bwt.xml is a Dec 6 2026 snapshot: stamps 6:00-7:00 am CST (UTC-6). 8:00 am CST = 14:00 UTC.
const NOW = Date.UTC(2026, 11, 6, 14, 0);
const HOUR = 3600 * 1000;
const IDS = Object.values(BRIDGE_PAGE_IDS);

const rows = (block) =>
  Object.fromEntries(
    [...block.matchAll(/<li><strong><span class="lang-en">([^<]*)<\/span>[\s\S]*?<\/strong>([\s\S]*?)<\/li>/g)].map((m) => [m[1], m[2]]),
  );
const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const state = (block) => /data-state="(\w+)"/.exec(block)[1];

// ---- numbers match the homepage for the same feed ----
const fields = buildFields(XML, NOW);
for (const id of IDS) {
  const block = buildBridgeBlock(XML, id, NOW);
  assert.equal(state(block), "live", id);
  const r = rows(block);
  const short = { bm: "B&amp;M", gateway: "Gateway", veterans: "Veterans", los_indios: "Los Indios" }[id];
  const li = new RegExp(`<li><strong>${short}</strong>(.*?)</li>`).exec(fields.ports)[1];
  const phrases = [...li.matchAll(/<span>([^<]*)<\/span>/g)].map((m) => m[1]);
  let compared = 0;
  for (const ph of phrases) {
    let m;
    if ((m = /^(.+?) (\d+) min(?: \((\d+) lanes? open\))?$/.exec(ph))) {
      assert.ok(r[m[1]], `${id}: row ${m[1]}`);
      assert.ok(text(r[m[1]]).startsWith(`${m[2]} min`), `${id} ${m[1]} wait`);
      if (m[3]) assert.match(text(r[m[1]]), new RegExp(`${m[3]} lanes? open`), `${id} ${m[1]} lanes`);
      compared += 1;
    } else if ((m = /^(.+?) closed$/.exec(ph))) {
      assert.match(text(r[m[1]]), /Closed/, `${id} ${m[1]} closed`);
      compared += 1;
    }
  }
  assert.ok(compared >= 2, `${id} compared ${compared} lanes`);
  assert.equal(Object.keys(r).length, compared, `${id}: no extra rows`);
  const [clock, hh] = id === "bm" ? ["6:00 am", "06"] : ["7:00 am", "07"]; // B&M is stamped an hour earlier in the snapshot
  assert.ok(block.includes(`Dec 6, 2026 · ${clock} CST`), `${id} updated stamp`);
  assert.ok(block.includes(`<time datetime="2026-12-06T${hh}:00-06:00">`), `${id} datetime`);
}

// Specific lanes from the snapshot.
{
  const bm = rows(buildBridgeBlock(XML, "bm", NOW));
  assert.match(text(bm.Vehicles), /^60 min 2 lanes open/);
  assert.match(text(bm.Ready), /^60 min 1 lane open/); // singular
  assert.match(text(bm.Pedestrian), /^0 min 1 lane open/);
  assert.equal(bm.SENTRI, undefined, "N/A lanes are not shown");
  const gw = rows(buildBridgeBlock(XML, "gateway", NOW));
  assert.match(text(gw.Ready), /Closed/);
  assert.match(text(gw["Pedestrian Ready"]), /Closed/);
  const li = rows(buildBridgeBlock(XML, "los_indios", NOW));
  assert.match(text(li.Commercial), /Closed/);
  assert.match(text(li.FAST), /Closed/);
  assert.match(text(li.Vehicles), /^5 min 1 lane open/);
  const vet = rows(buildBridgeBlock(XML, "veterans", NOW));
  assert.match(text(vet.SENTRI), /^30 min 2 lanes open/);
  assert.match(buildBridgeBlock(XML, "veterans", NOW), /Hours<\/span><span class="lang-es">Horario<\/span>: 6 am-Midnight/);
}

// Spanish text is in the same block.
{
  const b = buildBridgeBlock(XML, "bm", NOW);
  for (const es of ["Vehículos", "Peatones", "carriles abiertos", "carril abierto", "Actualizado ", "Fuente: CBP", "Tiempos de espera ahora"]) {
    assert.ok(b.includes(es), es);
  }
}

// ---- stale, missing and odd data: "unavailable", never numbers ----
const noNumbers = (block) => {
  assert.equal(state(block), "unavailable");
  assert.ok(!block.includes("lane-wait"), "no wait numbers");
  assert.ok(!/\d+ min/.test(text(block)), "no minutes");
  assert.match(block, /<a href="\.\.\/">/, "links to the homepage");
};
noNumbers(buildBridgeBlock(XML, "bm", NOW + BRIDGE_MAX_AGE_MS + 7 * HOUR));
// Veterans' newest stamp is 7:00 am CST = 13:00 UTC.
assert.equal(state(buildBridgeBlock(XML, "veterans", Date.UTC(2026, 11, 6, 13, 0) + BRIDGE_MAX_AGE_MS)), "live", "exactly at the limit is still live");
noNumbers(buildBridgeBlock(XML, "veterans", Date.UTC(2026, 11, 6, 13, 0) + BRIDGE_MAX_AGE_MS + 1));
noNumbers(buildBridgeBlock("", "bm", NOW));
noNumbers(buildBridgeBlock("<rss>garbage</rss>", "gateway", NOW));
{
  // Only B&M in the feed: the other bridges are unavailable.
  const onlyBm = XML.replace(/<item>(?:(?!<\/item>)[\s\S])*?Gateway[\s\S]*?<\/item>/, "");
  assert.equal(state(buildBridgeBlock(onlyBm, "bm", NOW)), "live");
  noNumbers(buildBridgeBlock(onlyBm, "gateway", NOW));
}
{
  // No "Date:" line and the clock just after midnight: "7:00 am" would land in the future, so do not trust it.
  const noDate = XML.replace(/Date: 12\/6\/2026/g, "");
  noNumbers(buildBridgeBlock(noDate, "bm", Date.UTC(2026, 11, 7, 6, 10))); // 12:10 am CST on Dec 7
  assert.equal(state(buildBridgeBlock(noDate, "bm", NOW)), "live", "same feed is fine during the day");
}
{
  // A different feed day than the clock's day (dated stamps are used, so this is stale).
  noNumbers(buildBridgeBlock(XML, "veterans", Date.UTC(2026, 11, 8, 14, 0)));
}
{
  // Daylight saving: a July feed (CDT, UTC-5) formats with CDT and the right offset.
  const july = XML.replace(/12\/6\/2026/g, "7/15/2026").replace(/ CST/g, " CDT");
  const b = buildBridgeBlock(july, "bm", Date.UTC(2026, 6, 15, 13, 0));
  assert.equal(state(b), "live");
  assert.match(b, /Updated <\/span><span class="lang-es">Actualizado <\/span>Jul 15, 2026 · 6:00 am CDT/);
}
{
  // "Update pending" and an HTML-looking hours line.
  const pending = XML.replace("General Lanes: At 7:00 am CST 60 min delay 2 lane(s) open", "General Lanes: Update Pending");
  const b = buildBridgeBlock(pending, "gateway", NOW);
  assert.equal(state(b), "live");
  assert.match(text(rows(b).Vehicles), /Update pending/);
  const evil = XML.replace("Hours: 24 hrs/day <br/> Date: 12/6/2026", "Hours: 6 &lt;script&gt;x&lt;/script&gt; <br/> Date: 12/6/2026");
  assert.ok(!/<script/i.test(buildBridgeBlock(evil, "bm", NOW)), "hours text is escaped");
}

{
  // CBP renames "Passenger Vehicles": the pedestrian row alone must not look like a live page.
  const renamed = XML.replace(/Passenger Vehicles/g, "Cars");
  for (const id of IDS) noNumbers(buildBridgeBlock(renamed, id, NOW));
  // A vehicle lane with no wait ("N/A") is also incomplete.
  const noVehicleLane = XML.replace(/(<title>Brownsville - B&amp;M[\s\S]*?)General Lanes: At 6:00 am CST 60 min delay 2 lane\(s\) open/, "$1General Lanes: N/A");
  assert.notEqual(noVehicleLane, XML);
  noNumbers(buildBridgeBlock(noVehicleLane, "bm", NOW));
  assert.equal(state(buildBridgeBlock(noVehicleLane, "gateway", NOW)), "live", "other bridges are unaffected");
  // Vehicles closed is a real answer, not missing data.
  const closed = XML.replace(/(<title>Brownsville - Gateway[\s\S]*?)General Lanes: At 7:00 am CST 60 min delay 2 lane\(s\) open/, "$1General Lanes: Lanes Closed");
  assert.match(text(rows(buildBridgeBlock(closed, "gateway", NOW)).Vehicles), /Closed/);
}

{
  // A bridge closed overnight has no "At ..." report times: freshness comes from the feed's publish time
  // (Dec 6 08:15 EST = 7:15 am CST = 13:15 UTC), and the block still answers "Closed" with the hours.
  const closedItem = (id, titleRe) =>
    XML.replace(new RegExp(`(<title>${titleRe}[\\s\\S]*?</description>)`), (m) => m.replace(/At [0-9:]+ [ap]m CST \d+ min delay \d+ lane\(s\) open/g, "Lanes Closed"));
  const night = closedItem("los_indios", "Brownsville - Los Indios");
  assert.ok(!/Los Indios[\s\S]*?At [0-9:]+ [ap]m CST[\s\S]*?<\/item>/.test(night.split("<item>").find((b) => b.includes("Los Indios"))), "no stamps left in the Los Indios item");
  const b = buildBridgeBlock(night, "los_indios", NOW);
  assert.equal(state(b), "live");
  assert.match(text(rows(b).Vehicles), /Closed/);
  assert.match(text(b), /Hours Horario : 6 am-10 pm/);
  assert.ok(b.includes("Dec 6, 2026 · 7:15 am CST"), "uses the feed publish time");
  assert.ok(b.includes('<time datetime="2026-12-06T07:15-06:00">'));
  // Other bridges in the same feed keep their own report times.
  assert.ok(buildBridgeBlock(night, "gateway", NOW).includes("7:00 am CST"));
  // The 3 hour limit applies to the feed time too, and to the future.
  const feedAt = Date.UTC(2026, 11, 6, 13, 15, 6); // the feed's pubDate to the second
  assert.equal(state(buildBridgeBlock(night, "los_indios", feedAt + BRIDGE_MAX_AGE_MS)), "live");
  noNumbers(buildBridgeBlock(night, "los_indios", feedAt + BRIDGE_MAX_AGE_MS + 1));
  noNumbers(buildBridgeBlock(night, "los_indios", feedAt - 91 * 60 * 1000));
  // No report times and no publish time at all: nothing to judge freshness by.
  noNumbers(buildBridgeBlock(night.replace(/<pubDate>[^<]*<\/pubDate>/g, ""), "los_indios", NOW));
}

{
  // CBP stamps the next hour: posted at 8:45 am it reads "At 9:00 am". Veterans' newest stamp is 7:00 am CST (13:00 UTC).
  const stamp = Date.UTC(2026, 11, 6, 13, 0);
  const MIN = 60 * 1000;
  for (const ahead of [0, 15, 45, 60, 89]) {
    assert.equal(state(buildBridgeBlock(XML, "veterans", stamp - ahead * MIN)), "live", `${ahead} min early`);
  }
  assert.equal(state(buildBridgeBlock(XML, "veterans", stamp - 90 * MIN)), "live", "exactly 90 min early is the limit");
  noNumbers(buildBridgeBlock(XML, "veterans", stamp - 90 * MIN - 1));
  noNumbers(buildBridgeBlock(XML, "veterans", stamp - 2 * 60 * MIN));
  // The midnight case is still rejected: no Date line, 12:10 am, a "6:00 am" stamp placed on today is 5h50 ahead.
  noNumbers(buildBridgeBlock(XML.replace(/Date: 12\/6\/2026/g, ""), "bm", Date.UTC(2026, 11, 7, 6, 10)));
}

// ---- applyBridgeBlock ----
assert.equal(applyBridgeBlock("<p>no marker</p>", "X"), null);
assert.equal(applyBridgeBlock("a<!--bwt:bridge-->old<!--/bwt:bridge-->b", "$&X"), "a<!--bwt:bridge-->$&X<!--/bwt:bridge-->b");

// ---- the Pages Function ----
const REAL_PAGES = Object.fromEntries(
  Object.keys(BRIDGE_PAGE_IDS).map((p) => [p, fs.readFileSync(path.join(ROOT, p.slice(1), "index.html"), "utf8")]),
);
const FALLBACK = '<!--bwt:bridge--><section id="bridgeWaits" data-state="static"></section><!--/bwt:bridge-->';
const PAGES = Object.fromEntries(
  Object.entries(REAL_PAGES).map(([p, html]) => [p, html.replace("</nav>", () => `</nav>${FALLBACK}`)]),
);
for (const [p, html] of Object.entries(PAGES)) {
  assert.ok(!REAL_PAGES[p].includes("bwt:bridge"), `${p} has no wait-time marker`);
  assert.equal(html.split("<!--bwt:bridge-->").length, 2, `${p} test copy has one marker`);
}
const kvStore = (entries, { broken = false } = {}) => ({
  async get(key) {
    if (broken) throw new Error("KV down");
    return Object.prototype.hasOwnProperty.call(entries, key) ? entries[key] : null;
  },
});
const headers = { "content-type": "text/html; charset=utf-8", etag: 'W/"x"', "cache-control": "public, max-age=0, must-revalidate", "x-content-type-options": "nosniff" };
async function call(pathname, { kv, flag, method = "GET", page } = {}) {
  const url = "https://brownsvillewaittimes.com" + pathname;
  const env = { ...(kv === undefined ? {} : { BWT_KV: kv }), ...(flag === undefined ? {} : { BRIDGE_PAGES_LIVE: flag }) };
  const res = await onRequest({
    request: new Request(url, { method }),
    env,
    next: async () => page ?? (PAGES[pathname] ? new Response(PAGES[pathname], { headers }) : new Response("nope", { status: 404, headers: { "content-type": "text/html" } })),
  });
  return { res, body: await res.text() };
}
const realNow = Date.now;
Date.now = () => NOW;
try {
  const KV = kvStore({ "bwt.xml": XML });

  // Flag off (unset, "", "0", "true"): the static page, untouched.
  for (const flag of [undefined, "", "0", "true"]) {
    for (const p of Object.keys(PAGES)) {
      const { res, body } = await call(p, { kv: KV, flag });
      assert.equal(body, PAGES[p], `${p} flag=${flag}`);
      assert.equal(res.headers.get("x-bwt-source"), null);
    }
  }

  // Flag on: only the marker content changes; headers like the homepage's.
  const strip = (s) => s.replace(/<!--bwt:bridge-->[\s\S]*?<!--\/bwt:bridge-->/, "");
  for (const [p, id] of Object.entries(BRIDGE_PAGE_IDS)) {
    const { res, body } = await call(p, { kv: KV, flag: "1" });
    assert.equal(res.status, 200, p);
    assert.equal(res.headers.get("x-bwt-source"), "kv", p);
    assert.equal(res.headers.get("cache-control"), "public, max-age=60", p);
    assert.equal(res.headers.get("etag"), null, p);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff", p);
    assert.ok(body.includes(`<!--bwt:bridge-->${buildBridgeBlock(XML, id, NOW)}<!--/bwt:bridge-->`), p);
    assert.equal(strip(body), strip(PAGES[p]), `${p}: nothing outside the marker changes`);
  }

  // The real pages have no marker: flag on and fresh data still serve them untouched.
  for (const [p, html] of Object.entries(REAL_PAGES)) {
    const { res, body } = await call(p, { kv: KV, flag: "1", page: new Response(html, { headers }) });
    assert.equal(body, html, `${p}: no wait-time card`);
    assert.equal(res.headers.get("x-bwt-source"), null, p);
  }

  // Stale KV data: the page says unavailable.
  Date.now = () => NOW + 12 * HOUR;
  {
    const { body } = await call("/bm/", { kv: KV, flag: "1" });
    assert.match(body, /data-state="unavailable"/);
    assert.ok(!body.includes("lane-wait"));
  }
  Date.now = () => NOW;

  // KV miss, KV error, no binding, a page without the marker, a 404: static page / response untouched.
  for (const [label, kv] of [["empty KV", kvStore({})], ["KV throws", kvStore({ "bwt.xml": XML }, { broken: true })], ["no binding", undefined]]) {
    const { body, res } = await call("/gateway/", { kv, flag: "1" });
    assert.equal(body, PAGES["/gateway/"], label);
    assert.equal(res.headers.get("x-bwt-source"), null, label);
  }
  {
    const { body } = await call("/bm/", { kv: KV, flag: "1", page: new Response("<html>no marker</html>", { headers }) });
    assert.equal(body, "<html>no marker</html>");
  }
  {
    const { res } = await call("/bm/", { kv: KV, flag: "1", page: new Response("gone", { status: 404, headers }) });
    assert.equal(res.status, 404);
  }

  // Other paths and methods are not touched.
  {
    const noSlash = await call("/bm", { kv: KV, flag: "1" });
    assert.equal(noSlash.res.status, 404, "/bm without a slash passes straight through");
    const post = await call("/bm/", { kv: KV, flag: "1", method: "POST" });
    assert.equal(post.body, PAGES["/bm/"]);
    const privacy = await call("/privacy/", { kv: KV, flag: "1" });
    assert.equal(privacy.res.status, 404);
  }
} finally {
  Date.now = realNow;
}

console.log("bridge pages: OK");
